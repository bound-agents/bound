import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { assembleContext, CONTEXT_DETAIL_SPAN_THRESHOLD_MS } from "../context-assembly";

describe("Context Assembly OTEL Spans", () => {
	let db: Database;
	let tmpDir: string;
	let provider: TracerProvider;
	let exporter: InMemorySpanExporter;
	let userId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "context-spans-test-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		userId = randomUUID();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
		context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
		});
		trace.setGlobalTracerProvider(provider);
	});
	beforeEach(() => exporter.reset());
	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
		await provider.shutdown();
		trace.disable();
		context.disable();
	});

	function createThread(withMessage = true): string {
		const threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[threadId, userId, "web", "local", 0, "Test", null, null, null, null, now, now, now, 0],
		);
		if (withMessage)
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), threadId, "user", "hello", null, null, now, now, "local", 0],
			);
		return threadId;
	}

	function assembleUnderParent(threadId: string, params: Record<string, unknown> = {}) {
		const parent = trace.getTracer("test").startSpan("agent-loop.assemble-context");
		context.with(trace.setSpan(context.active(), parent), () =>
			assembleContext({ db, threadId, userId, detailSpanThresholdMs: 0, ...params }),
		);
		parent.end();
		return exporter.getFinishedSpans();
	}

	it("uses exactly three direct durable context children and moves every stage to timed events", () => {
		const spans = assembleUnderParent(createThread());
		const contextSpans = spans.filter((span) => span.name.startsWith("context."));
		expect(contextSpans).toHaveLength(3);
		expect(contextSpans.map((span) => span.name).sort()).toEqual([
			"context.budget",
			"context.contextualize",
			"context.history.prepare",
		]);
		const parent = spans.find((span) => span.name === "agent-loop.assemble-context");
		for (const span of contextSpans)
			expect(span.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
		const events = contextSpans.flatMap((span) => span.events);
		for (const name of [
			"context.stage-1-message-retrieval",
			"context.stage-1.5-retroactive-result-truncation",
			"context.stage-2-purge-substitution",
			"context.stage-2.5-role-filtering",
			"context.stage-3-tool-pair-sanitization",
			"context.stage-4-message-queueing",
			"context.stage-5-annotation",
			"context.stage-5b-content-substitution",
			"context.stage-5.5-volatile-enrichment",
			"context.stage-6-assembly",
			"context.stage-7-budget-validation",
			"context.stage-8-metric-recording",
			"context.helper.annotate-with-tokens",
			"context.helper.tokenize-system-prompt",
			"context.helper.sum-history-tokens",
		]) {
			const event = events.find((candidate) => candidate.name === name);
			expect(event).toBeDefined(name);
			expect(typeof event?.attributes?.["context.elapsed_ms"]).toBe("number");
		}
		const history = contextSpans.find((span) => span.name === "context.history.prepare");
		expect(
			history?.events.find((event) => event.name === "context.stage-1-message-retrieval")
				?.attributes.message_count,
		).toBe(1);
		const budget = contextSpans.find((span) => span.name === "context.budget");
		expect(typeof budget?.attributes["context.total_tokens"]).toBe("number");
		expect(typeof budget?.attributes["context.headroom"]).toBe("number");
		expectSequentialPhases(contextSpans);
	});

	const hrNanos = ([seconds, nanos]: [number, number]) =>
		BigInt(seconds) * 1_000_000_000n + BigInt(nanos);

	/** Each phase span brackets only its own stages: history → contextualize → budget. */
	function expectSequentialPhases(contextSpans: ReturnType<typeof exporter.getFinishedSpans>) {
		const byName = (name: string) => {
			const span = contextSpans.find((candidate) => candidate.name === name);
			expect(span).toBeDefined(name);
			return span as NonNullable<typeof span>;
		};
		const history = byName("context.history.prepare");
		const contextualize = byName("context.contextualize");
		const budget = byName("context.budget");
		// The SDK anchors each span's clock to integer-ms Date.now() at creation, so
		// timestamps on different spans can skew by up to 1ms against each other.
		const skew = 1_000_000n;
		expect(hrNanos(history.endTime) <= hrNanos(contextualize.startTime) + skew).toBe(true);
		expect(hrNanos(contextualize.endTime) <= hrNanos(budget.startTime) + skew).toBe(true);
		expect(hrNanos(history.startTime) < hrNanos(budget.startTime)).toBe(true);
		expect(history.events.map((e) => e.name)).toContain("context.stage-1-message-retrieval");
		expect(history.events.map((e) => e.name)).not.toContain("context.stage-6-assembly");
		expect(contextualize.events.map((e) => e.name)).toContain("context.stage-6-assembly");
		expect(contextualize.events.map((e) => e.name)).not.toContain(
			"context.stage-7-budget-validation",
		);
		expect(budget.events.map((e) => e.name)).toContain("context.stage-7-budget-validation");
	}

	function expectContextSignals(spans: ReturnType<typeof exporter.getFinishedSpans>) {
		const contextSpans = spans.filter((span) => span.name.startsWith("context."));
		expect(contextSpans.length).toBeLessThanOrEqual(4);
		for (const span of contextSpans) {
			for (const event of span.events) {
				if (!event.name.startsWith("context.")) continue;
				expect(typeof event.attributes["context.elapsed_ms"]).toBe("number");
				expect(["ok", "error"]).toContain(event.attributes["context.outcome"]);
			}
		}
	}

	it("keeps the bounded span/event contract through truncation and budget pressure", () => {
		const truncationThread = createThread(false);
		const now = new Date().toISOString();
		for (let i = 0; i < 20; i++) {
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					truncationThread,
					i % 2 === 0 ? "user" : "assistant",
					"word ".repeat(200),
					null,
					null,
					new Date(Date.parse(now) + i * 1000).toISOString(),
					new Date(Date.parse(now) + i * 1000).toISOString(),
					"local",
					0,
				],
			);
		}
		const parent = trace.getTracer("test").startSpan("agent-loop.assemble-context");
		let result: ReturnType<typeof assembleContext>;
		context.with(trace.setSpan(context.active(), parent), () => {
			result = assembleContext({
				db,
				threadId: truncationThread,
				userId,
				contextWindow: 5_000,
				maxOutputTokens: 1_000,
				truncationTargetTokens: 100,
			});
		});
		parent.end();
		if (!result) throw new Error("expected truncation assembly result");
		expect(result.debug.truncated).toBeGreaterThan(0);
		expectContextSignals(exporter.getFinishedSpans());

		exporter.reset();
		const pressureThread = createThread();
		const pressureParent = trace.getTracer("test").startSpan("agent-loop.assemble-context");
		context.with(trace.setSpan(context.active(), pressureParent), () => {
			result = assembleContext({
				db,
				threadId: pressureThread,
				userId,
				contextWindow: 10_000,
				maxOutputTokens: 1_000,
				toolTokenEstimate: 9_500,
			});
		});
		pressureParent.end();
		if (!result) throw new Error("expected budget-pressure assembly result");
		expect(result.debug.budgetPressure).toBe(true);
		expectContextSignals(exporter.getFinishedSpans());
	});

	it("records an error event and status on the owning span without replacing the exception", () => {
		const parent = trace.getTracer("test").startSpan("agent-loop.assemble-context");
		const failure = new Error("forced stage failure");
		expect(() =>
			context.with(trace.setSpan(context.active(), parent), () =>
				assembleContext({
					db: new Proxy(db, {
						get(target, property, receiver) {
							if (property === "query")
								return () => {
									throw failure;
								};
							return Reflect.get(target, property, receiver);
						},
					}) as Database,
					threadId: createThread(),
					userId,
				}),
			),
		).toThrow(failure);
		parent.end();
		const spans = exporter.getFinishedSpans();
		expectContextSignals(spans);
		const history = spans.find((span) => span.name === "context.history.prepare");
		const event = history?.events.find(
			(candidate) => candidate.name === "context.stage-1-message-retrieval",
		);
		expect(event?.attributes["context.outcome"]).toBe("error");
		expect(event?.attributes["context.error"]).toContain("forced stage failure");
		expect(history?.status.code).toBe(2);
	});

	it("keeps optional no-history contextualization and budget events on durable spans", () => {
		const spans = assembleUnderParent(createThread(false), { noHistory: true });
		const contextualize = spans.find((span) => span.name === "context.contextualize");
		const budget = spans.find((span) => span.name === "context.budget");
		expect(
			contextualize?.events.some((event) => event.name === "context.stage-5.5-volatile-enrichment"),
		).toBe(true);
		expect(budget?.events.some((event) => event.name === "context.stage-7-budget-validation")).toBe(
			true,
		);
		expect(budget?.events.some((event) => event.name === "context.stage-8-metric-recording")).toBe(
			true,
		);
	});

	it("drops detailed phase spans on fast assemblies and keeps timings on the parent", () => {
		const spans = assembleUnderParent(createThread(), {
			detailSpanThresholdMs: Number.POSITIVE_INFINITY,
		});
		expect(spans.filter((span) => span.name.startsWith("context."))).toHaveLength(0);
		const parent = spans.find((span) => span.name === "agent-loop.assemble-context");
		expect(parent).toBeDefined();
		const attrs = parent?.attributes ?? {};
		expect(attrs["context.detail_spans"]).toBe(false);
		for (const key of [
			"context.assembly_ms",
			"context.history_ms",
			"context.contextualize_ms",
			"context.budget_ms",
			"context.total_tokens",
			"context.headroom",
			"context.truncated_messages",
		]) {
			expect(typeof attrs[key]).toBe("number");
		}
		const total = attrs["context.assembly_ms"] as number;
		const phaseSum =
			(attrs["context.history_ms"] as number) +
			(attrs["context.contextualize_ms"] as number) +
			(attrs["context.budget_ms"] as number);
		expect(phaseSum).toBeLessThanOrEqual(total + 1);
	});

	it("exports detail exactly when assembly time reaches the threshold", () => {
		expect(CONTEXT_DETAIL_SPAN_THRESHOLD_MS).toBe(500);
		const detailed = assembleUnderParent(createThread(), { detailSpanThresholdMs: 0 });
		expect(detailed.filter((span) => span.name.startsWith("context."))).toHaveLength(3);
		const parent = detailed.find((span) => span.name === "agent-loop.assemble-context");
		expect(parent?.attributes["context.detail_spans"]).toBe(true);
		// Budget attributes stay on the budget span, not duplicated onto the parent.
		expect(parent?.attributes["context.total_tokens"]).toBeUndefined();
		const phaseStart = Math.min(
			...detailed
				.filter((span) => span.name.startsWith("context."))
				.map((span) => Number(hrNanos(span.startTime) / 1_000_000n)),
		);
		expect(Number.isFinite(phaseStart)).toBe(true);
	});

	it("always exports detail when a fast assembly fails", () => {
		const parent = trace.getTracer("test").startSpan("agent-loop.assemble-context");
		const failure = new Error("fast failure");
		expect(() =>
			context.with(trace.setSpan(context.active(), parent), () =>
				assembleContext({
					db: new Proxy(db, {
						get(target, property, receiver) {
							if (property === "query")
								return () => {
									throw failure;
								};
							return Reflect.get(target, property, receiver);
						},
					}) as Database,
					threadId: createThread(),
					userId,
					detailSpanThresholdMs: Number.POSITIVE_INFINITY,
				}),
			),
		).toThrow(failure);
		parent.end();
		const history = exporter
			.getFinishedSpans()
			.find((span) => span.name === "context.history.prepare");
		expect(history?.status.code).toBe(2);
		expect(history?.events.some((event) => event.name === "exception")).toBe(true);
	});
});

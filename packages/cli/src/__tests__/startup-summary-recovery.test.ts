import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { withEmptyRetry } from "../../../llm/src/drivers/shared";
import {
	runStartupSummaryRecovery,
	selectThreadsNeedingSummary,
} from "../commands/start/inference";

describe("startup summary recovery selection (#480)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	afterEach(() => {
		db.close();
	});

	function thread(
		id: string,
		lastMessageAt: string,
		opts: { summary?: string | null; through?: string | null; coverage?: unknown } = {},
	): void {
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at,
			   deleted, summary, summary_through, summary_coverage)
			 VALUES (?, 'u', 'web', 'h', ?, ?, ?, 0, ?, ?, ?)`,
			[
				id,
				lastMessageAt,
				lastMessageAt,
				lastMessageAt,
				opts.summary ?? null,
				opts.through ?? null,
				opts.coverage === undefined ? null : JSON.stringify(opts.coverage),
			],
		);
	}

	function message(threadId: string, id: string, role: string, createdAt: string): void {
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
			 VALUES (?, ?, ?, 'x', ?, 'h', 0)`,
			[id, threadId, role, createdAt],
		);
	}

	it("selects a stale non-null summary whose cursor trails a user/assistant row", () => {
		thread("stale", "2026-01-01T00:05:00.000Z", {
			summary: "old summary",
			through: "2026-01-01T00:01:00.000Z",
			coverage: { status: "ok" },
		});
		message("stale", "s1", "user", "2026-01-01T00:00:00.000Z");
		message("stale", "s2", "assistant", "2026-01-01T00:01:00.000Z");
		message("stale", "s3", "user", "2026-01-01T00:04:00.000Z");
		message("stale", "s4", "assistant", "2026-01-01T00:05:00.000Z");

		thread("current", "2026-01-01T00:05:00.000Z", {
			summary: "fresh",
			through: "2026-01-01T00:05:00.000Z",
			coverage: { status: "ok" },
		});
		message("current", "c1", "assistant", "2026-01-01T00:05:00.000Z");

		expect(selectThreadsNeedingSummary(db).map((r) => r.id)).toEqual(["stale"]);
	});

	it("selects a failed summary even when its cursor is current", () => {
		thread("failed", "2026-01-01T00:01:00.000Z", {
			summary: "kept",
			through: "2026-01-01T00:01:00.000Z",
			coverage: { status: "failed", attempts: 1 },
		});
		message("failed", "f1", "assistant", "2026-01-01T00:01:00.000Z");

		expect(selectThreadsNeedingSummary(db).map((r) => r.id)).toEqual(["failed"]);
	});

	it("tool-only deltas past the cursor do not make a thread stale", () => {
		thread("tool-only", "2026-01-01T00:09:00.000Z", {
			summary: "s",
			through: "2026-01-01T00:01:00.000Z",
			coverage: { status: "ok" },
		});
		message("tool-only", "t1", "assistant", "2026-01-01T00:01:00.000Z");
		message("tool-only", "t2", "tool_call", "2026-01-01T00:08:00.000Z");
		message("tool-only", "t3", "tool_result", "2026-01-01T00:09:00.000Z");

		expect(selectThreadsNeedingSummary(db)).toEqual([]);
	});

	it("orders absent, then failed, then stale so failed threads are not starved by LIMIT", () => {
		// Ten recently-active stale threads would fill LIMIT 10 under recency order.
		for (let i = 0; i < 10; i++) {
			const id = `stale-${i}`;
			const at = `2026-01-02T00:${String(10 + i).padStart(2, "0")}:00.000Z`;
			thread(id, at, {
				summary: "s",
				through: "2026-01-01T00:00:00.000Z",
				coverage: { status: "ok" },
			});
			message(id, `${id}-a`, "assistant", "2026-01-01T00:00:00.000Z");
			message(id, `${id}-u`, "user", at);
		}
		thread("failed-old", "2025-06-01T00:00:00.000Z", {
			summary: "s",
			through: "2025-06-01T00:00:00.000Z",
			coverage: { status: "failed" },
		});
		message("failed-old", "fo", "assistant", "2025-06-01T00:00:00.000Z");
		thread("absent-old", "2025-05-01T00:00:00.000Z");
		message("absent-old", "ao", "assistant", "2025-05-01T00:00:00.000Z");

		const ids = selectThreadsNeedingSummary(db).map((r) => r.id);
		expect(ids).toHaveLength(10);
		expect(ids.slice(0, 2)).toEqual(["absent-old", "failed-old"]);
		expect(ids[2]).toBe("stale-9");
	});
});

describe("startup summary recovery tracing", () => {
	let exporter: InMemorySpanExporter;
	let provider: TracerProvider;

	beforeEach(() => {
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
		});
		context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
		trace.setGlobalTracerProvider(provider);
	});

	afterEach(async () => {
		await provider.shutdown();
		trace.disable();
		context.disable();
	});

	it("nests provider requests under bounded startup recovery extraction spans", async () => {
		await runStartupSummaryRecovery(["thread-a", "thread-b"], async () => {
			for await (const _chunk of withEmptyRetry(
				async function* () {
					yield { type: "text" as const, text: "summary" };
					yield {
						type: "done" as const,
						usage: {
							input_tokens: 1,
							output_tokens: 1,
							cache_write_tokens: null,
							cache_read_tokens: null,
							estimated: false,
						},
					};
				},
				{ maxRetries: 0, isAborted: () => false, providerName: "test-provider" },
			)) {
				// Consume the synthetic summary provider stream.
			}
		});

		const spans = exporter.getFinishedSpans();
		const recovery = spans.find((span) => span.name === "startup.summary-recovery");
		const extractions = spans.filter((span) => span.name === "startup.summary-extraction");
		const requests = spans.filter((span) => span.name === "llm.provider.request");

		expect(recovery).toBeDefined();
		expect(recovery?.attributes["startup.summary_recovery.queue_count"]).toBe(2);
		expect(recovery?.attributes.outcome).toBe("success");
		expect(extractions).toHaveLength(2);
		expect(
			extractions.every(
				(span) => span.parentSpanContext?.spanId === recovery?.spanContext().spanId,
			),
		).toBe(true);
		expect(requests).toHaveLength(2);
		expect(
			requests.every((request) =>
				extractions.some(
					(extraction) => request.parentSpanContext?.spanId === extraction.spanContext().spanId,
				),
			),
		).toBe(true);
	});

	it("records extraction failures without leaving the recovery span open", async () => {
		await runStartupSummaryRecovery(["thread-a", "thread-b"], async (threadId) => {
			if (threadId === "thread-b") throw new Error("summary failed");
		});

		const spans = exporter.getFinishedSpans();
		const recovery = spans.find((span) => span.name === "startup.summary-recovery");
		const failed = spans.find(
			(span) =>
				span.name === "startup.summary-extraction" && span.attributes["thread.id"] === "thread-b",
		);

		expect(recovery?.attributes.outcome).toBe("partial_failure");
		expect(recovery?.attributes["startup.summary_recovery.failed_count"]).toBe(1);
		expect(failed?.status.code).toBe(2);
	});
});

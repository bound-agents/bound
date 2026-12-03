import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
	startLoopWait,
	traceLoopPhase,
	traceLoopWait,
	WAIT_OUTCOME_ATTRIBUTE,
	WAIT_TIMEOUT_ATTRIBUTE,
} from "../phase-spans";

describe("phase-spans", () => {
	let exporter: InMemorySpanExporter;
	let provider: TracerProvider;

	beforeEach(() => {
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter })],
		});
		trace.setGlobalTracerProvider(provider);
	});

	afterEach(async () => {
		await provider.shutdown();
		trace.disable();
	});

	it("traceLoopPhase records OK status and attributes, and nests active context", async () => {
		const result = await traceLoopPhase(
			"loop.test_phase",
			async () => {
				await traceLoopPhase("loop.nested_phase", () => "inner");
				return 42;
			},
			{ "test.attr": "ok" },
		);
		expect(result).toBe(42);
		const spans = exporter.getFinishedSpans();
		const parent = spans.find((s) => s.name === "loop.test_phase");
		const child = spans.find((s) => s.name === "loop.nested_phase");
		expect(parent?.status.code).toBe(SpanStatusCode.OK);
		expect(parent?.attributes["test.attr"]).toBe("ok");
		expect(child).toBeDefined();
	});

	it("traceLoopPhase records ERROR status and rethrows on Error and non-Error throws", async () => {
		await expect(
			traceLoopPhase("loop.err_phase", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		await expect(
			traceLoopPhase("loop.str_phase", async () => {
				throw "plain failure";
			}),
		).rejects.toBe("plain failure");

		const spans = exporter.getFinishedSpans();
		const errSpan = spans.find((s) => s.name === "loop.err_phase");
		const strSpan = spans.find((s) => s.name === "loop.str_phase");
		expect(errSpan?.status).toEqual({ code: SpanStatusCode.ERROR, message: "boom" });
		expect(strSpan?.status).toEqual({ code: SpanStatusCode.ERROR, message: "plain failure" });
	});

	it("traceLoopWait records budget and classified outcome on resolve, timeout, and throw", async () => {
		const ok = await traceLoopWait(
			"loop.wait_ok",
			5_000,
			async () => "done",
			() => "resolved",
			{ attributes: { "wait.kind": "test" } },
		);
		expect(ok).toBe("done");

		const timed = await traceLoopWait(
			"loop.wait_timeout",
			1_000,
			async () => null,
			() => "timeout",
		);
		expect(timed).toBeNull();

		await expect(
			traceLoopWait(
				"loop.wait_aborted",
				2_000,
				async () => {
					throw new Error("cancelled");
				},
				() => "resolved",
				{ isAborted: () => true },
			),
		).rejects.toThrow("cancelled");

		await expect(
			traceLoopWait(
				"loop.wait_failed",
				2_000,
				async () => {
					throw new Error("network");
				},
				() => "resolved",
				{ isAborted: () => false },
			),
		).rejects.toThrow("network");

		const spans = exporter.getFinishedSpans();
		const okSpan = spans.find((s) => s.name === "loop.wait_ok");
		const timedSpan = spans.find((s) => s.name === "loop.wait_timeout");
		const abortedSpan = spans.find((s) => s.name === "loop.wait_aborted");
		const failedSpan = spans.find((s) => s.name === "loop.wait_failed");

		expect(okSpan?.attributes[WAIT_TIMEOUT_ATTRIBUTE]).toBe(5_000);
		expect(okSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("resolved");
		expect(okSpan?.attributes["wait.kind"]).toBe("test");
		expect(timedSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("timeout");
		expect(abortedSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("aborted");
		expect(failedSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("resolved");
		expect(failedSpan?.status.code).toBe(SpanStatusCode.ERROR);
	});

	it("startLoopWait settles once with OK or ERROR status", () => {
		const okWait = startLoopWait("loop.stream_ok", 30_000, { "stream.kind": "relay" });
		okWait.settle("resolved");
		// Second settle is a no-op
		okWait.settle("timeout", new Error("ignored"));

		const errWait = startLoopWait("loop.stream_err", 10_000);
		errWait.settle("timeout", new Error("timed out"));

		const strErrWait = startLoopWait("loop.stream_str_err", 10_000);
		strErrWait.settle("aborted", "abort reason");

		const spans = exporter.getFinishedSpans();
		const okSpan = spans.find((s) => s.name === "loop.stream_ok");
		const errSpan = spans.find((s) => s.name === "loop.stream_err");
		const strErrSpan = spans.find((s) => s.name === "loop.stream_str_err");

		expect(okSpan?.attributes[WAIT_TIMEOUT_ATTRIBUTE]).toBe(30_000);
		expect(okSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("resolved");
		expect(okSpan?.status.code).toBe(SpanStatusCode.OK);

		expect(errSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("timeout");
		expect(errSpan?.status).toEqual({ code: SpanStatusCode.ERROR, message: "timed out" });

		expect(strErrSpan?.attributes[WAIT_OUTCOME_ATTRIBUTE]).toBe("aborted");
		expect(strErrSpan?.status).toEqual({ code: SpanStatusCode.ERROR, message: "abort reason" });
	});
});

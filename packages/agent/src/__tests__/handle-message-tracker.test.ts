import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import { extractInboundTurnContext, HandleMessageTracker } from "../handle-message-tracker";

describe("HandleMessageTracker", () => {
	let exporter: InMemorySpanExporter;
	let provider: TracerProvider;

	beforeAll(() => {
		exporter = new InMemorySpanExporter();
		provider = new TracerProvider({
			spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
		});
		trace.setGlobalTracerProvider(provider);
	});

	beforeEach(() => {
		exporter.reset();
	});

	afterAll(async () => {
		await provider.shutdown();
		trace.disable();
	});

	function findSpan(name: string): ReadableSpan | undefined {
		return exporter.getFinishedSpans().find((s) => s.name === name);
	}

	function findSpans(name: string): ReadableSpan[] {
		return exporter.getFinishedSpans().filter((s) => s.name === name);
	}

	it("opens and closes an agent.handle-message span", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		expect(tracker.listOpenTurns()).toEqual(["thread-1"]);
		tracker.closeTurn("thread-1");
		expect(tracker.listOpenTurns()).toEqual([]);
		const span = findSpan("agent.handle-message");
		expect(span).toBeDefined();
		expect(span?.attributes["thread.id"]).toBe("thread-1");
	});

	it("close is no-op when nothing is open", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		expect(() => tracker.closeTurn("ghost")).not.toThrow();
		expect(findSpans("agent.handle-message").length).toBe(0);
	});

	it("opening a turn while one is open closes the prior turn with an OK terminal span", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openTurn("thread-1");
		tracker.closeTurn("thread-1");

		const spans = findSpans("agent.handle-message");
		expect(spans).toHaveLength(2);
		expect(spans.every((span) => span.status.code === 1)).toBe(true);
		expect(spans.every((span) => span.attributes["thread.id"] === "thread-1")).toBe(true);
	});

	it("error close stamps status and reason attribute", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.closeTurn("thread-1", "error", "user_canceled");
		const span = findSpan("agent.handle-message");
		expect(span?.status.code).toBe(2); // ERROR
		expect(span?.status.message).toBe("user_canceled");
		expect(span?.attributes["error.reason"]).toBe("user_canceled");
	});

	it("dispatches parent under the open turn so they share a trace", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openDispatch("thread-1", "call-1", "boundless_bash");
		tracker.closeDispatch("call-1");
		tracker.closeTurn("thread-1");

		const turn = findSpan("agent.handle-message");
		const dispatch = findSpan("tool.dispatch");
		expect(turn).toBeDefined();
		expect(dispatch).toBeDefined();
		expect(dispatch?.spanContext().traceId).toBe(turn?.spanContext().traceId);
		expect(dispatch?.parentSpanContext?.spanId).toBe(turn?.spanContext().spanId);
	});

	it("parallel dispatches share the same parent turn span", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openDispatch("thread-1", "call-a", "tool_a");
		tracker.openDispatch("thread-1", "call-b", "tool_b");
		tracker.closeDispatch("call-a");
		tracker.closeDispatch("call-b");
		tracker.closeTurn("thread-1");

		const dispatches = findSpans("tool.dispatch");
		expect(dispatches.length).toBe(2);
		const parentIds = new Set(dispatches.map((s) => s.parentSpanContext?.spanId));
		expect(parentIds.size).toBe(1);
	});

	it("reopening a dispatch with the same callId closes the prior with ERROR", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openDispatch("thread-1", "call-1", "tool_a");
		tracker.openDispatch("thread-1", "call-1", "tool_a");
		tracker.closeDispatch("call-1");
		tracker.closeTurn("thread-1");

		const dispatches = findSpans("tool.dispatch");
		expect(dispatches.length).toBe(2);
		const errored = dispatches.find((s) => s.status.code === 2);
		expect(errored?.attributes["error.reason"]).toBe("dispatch_replaced");
	});

	it("closes the span of the named row when two dispatches share a call ID (#1016)", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openDispatch("thread-1", "call-1", "tool_a", "row-1");
		tracker.openDispatch("thread-1", "call-1", "tool_a", "row-2");
		expect(tracker.listOpenDispatches()).toEqual(["row-1", "row-2"]);
		tracker.closeDispatch("row-2");
		expect(tracker.listOpenDispatches()).toEqual(["row-1"]);
	});

	it("closeDispatchesForThread closes all matching dispatches", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openTurn("thread-2");
		tracker.openDispatch("thread-1", "call-1", "tool_a");
		tracker.openDispatch("thread-1", "call-2", "tool_b");
		tracker.openDispatch("thread-2", "call-3", "tool_c");
		const closed = tracker.closeDispatchesForThread("thread-1", "thread_canceled");
		expect(closed).toBe(2);
		expect(tracker.listOpenDispatches()).toEqual(["call-3"]);
	});

	it("getDispatchContext returns null after close", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openDispatch("thread-1", "call-1", "tool_a");
		expect(tracker.getDispatchContext("call-1")).not.toBeNull();
		tracker.closeDispatch("call-1");
		expect(tracker.getDispatchContext("call-1")).toBeNull();
	});

	it("watchdog sweep closes spans older than the timeout", () => {
		const tracker = new HandleMessageTracker({
			watchdogIntervalMs: 0,
			watchdogTimeoutMs: 1_000,
		});
		tracker.openTurn("thread-1");
		tracker.openDispatch("thread-1", "call-1", "tool_a");

		// First sweep: nothing old enough.
		expect(tracker.sweep(Date.now())).toBe(0);

		// Advance virtual clock past the timeout.
		const closed = tracker.sweep(Date.now() + 5_000);
		expect(closed).toBe(2);
		expect(tracker.listOpenTurns()).toEqual([]);
		expect(tracker.listOpenDispatches()).toEqual([]);

		const turn = findSpan("agent.handle-message");
		const dispatch = findSpan("tool.dispatch");
		expect(turn?.status.code).toBe(2); // ERROR
		expect(turn?.attributes["error.reason"]).toBe("watchdog_timeout");
		expect(dispatch?.attributes["error.reason"]).toBe("watchdog_timeout");
	});

	it("touchTurn refreshes last activity so a fresh turn survives the watchdog", () => {
		const tracker = new HandleMessageTracker({
			watchdogIntervalMs: 0,
			watchdogTimeoutMs: 1_000,
		});
		tracker.openTurn("thread-1");
		const touchBaseline = Date.now();

		tracker.touchTurn("thread-1");
		expect(tracker.sweep(touchBaseline + 500)).toBe(0);
		expect(tracker.listOpenTurns()).toEqual(["thread-1"]);
		tracker.closeTurn("thread-1");
	});

	it("watchdog sweep closes stale turns without requiring wall-clock sleeps", () => {
		const tracker = new HandleMessageTracker({
			watchdogIntervalMs: 0,
			watchdogTimeoutMs: 1_000,
		});
		const openedAt = Date.now();
		tracker.openTurn("thread-1");

		expect(tracker.sweep(openedAt + 1_500)).toBe(1);
		expect(tracker.listOpenTurns()).toEqual([]);
		const turn = findSpan("agent.handle-message");
		expect(turn?.status.code).toBe(2);
		expect(turn?.attributes["error.reason"]).toBe("watchdog_timeout");
	});

	it("endAllOpenSpans flushes both maps", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openTurn("thread-1");
		tracker.openTurn("thread-2");
		tracker.openDispatch("thread-1", "call-1", "tool_a");
		tracker.endAllOpenSpans("shutdown");
		expect(tracker.listOpenTurns()).toEqual([]);
		expect(tracker.listOpenDispatches()).toEqual([]);
		const turns = findSpans("agent.handle-message");
		const dispatches = findSpans("tool.dispatch");
		expect(turns.length).toBe(2);
		expect(dispatches.length).toBe(1);
		for (const s of [...turns, ...dispatches]) {
			expect(s.attributes["end.reason"]).toBe("shutdown");
		}
	});

	it("startWatchdog/stopWatchdog are idempotent", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 50 });
		tracker.startWatchdog();
		tracker.startWatchdog();
		tracker.stopWatchdog();
		tracker.stopWatchdog();
		// No assertions — just verifying no throw and clean teardown.
	});

	it("opens a fresh root trace instead of adopting an ambient span from another thread", () => {
		const manager = new AsyncLocalStorageContextManager().enable();
		context.setGlobalContextManager(manager);
		try {
			const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
			const ambient = trace.getTracer("test").startSpan("agent.handle-message.other-thread");
			context.with(trace.setSpan(context.active(), ambient), () => tracker.openTurn("thread-1"));
			ambient.end();
			tracker.closeTurn("thread-1");
			const turn = findSpans("agent.handle-message")[0];
			expect(turn).toBeDefined();
			expect(turn?.parentSpanContext?.spanId).toBeUndefined();
			expect(turn?.spanContext().traceId).not.toBe(ambient.spanContext().traceId);
		} finally {
			context.disable();
		}
	});

	it("parents under an explicit inbound context when one is supplied", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		const inbound = trace.getTracer("test").startSpan("client.send-message");
		tracker.openTurn("thread-1", trace.setSpan(context.active(), inbound));
		inbound.end();
		tracker.closeTurn("thread-1");
		const turn = findSpan("agent.handle-message");
		expect(turn?.spanContext().traceId).toBe(inbound.spanContext().traceId);
		expect(turn?.parentSpanContext?.spanId).toBe(inbound.spanContext().spanId);
	});

	for (const [label, carrier] of [
		["an empty carrier", "{}"],
		["malformed JSON", "{not json"],
		["a non-object carrier", "[1,2]"],
		["a malformed traceparent", JSON.stringify({ traceparent: "00-bad-ids-01" })],
	] as const) {
		it(`starts a fresh trace under an ambient span when the inbound carrier is ${label}`, () => {
			const manager = new AsyncLocalStorageContextManager().enable();
			context.setGlobalContextManager(manager);
			try {
				const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
				const ambient = trace.getTracer("test").startSpan("agent.handle-message.other-thread");
				context.with(trace.setSpan(context.active(), ambient), () => {
					const inbound = extractInboundTurnContext(carrier);
					expect(inbound).toBeDefined();
					expect(trace.getSpan(inbound as NonNullable<typeof inbound>)).toBeUndefined();
					tracker.openTurn("thread-1", inbound);
				});
				ambient.end();
				tracker.closeTurn("thread-1");
				const turn = findSpans("agent.handle-message")[0];
				expect(turn).toBeDefined();
				expect(turn?.parentSpanContext?.spanId).toBeUndefined();
				expect(turn?.spanContext().traceId).not.toBe(ambient.spanContext().traceId);
			} finally {
				context.disable();
			}
		});
	}

	it("extractInboundTurnContext adopts a valid inbound traceparent and ignores the ambient span", () => {
		const manager = new AsyncLocalStorageContextManager().enable();
		context.setGlobalContextManager(manager);
		try {
			const traceId = "0af7651916cd43dd8448eb211c80319c";
			const spanId = "b7ad6b7169203331";
			const ambient = trace.getTracer("test").startSpan("ambient");
			const inbound = context.with(trace.setSpan(context.active(), ambient), () =>
				extractInboundTurnContext(JSON.stringify({ traceparent: `00-${traceId}-${spanId}-01` })),
			);
			ambient.end();
			const parent = trace.getSpan(inbound as NonNullable<typeof inbound>)?.spanContext();
			expect(parent?.traceId).toBe(traceId);
			expect(parent?.spanId).toBe(spanId);
			expect(extractInboundTurnContext(undefined)).toBeUndefined();
		} finally {
			context.disable();
		}
	});

	it("getTurnContext returns null when no turn is open", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		expect(tracker.getTurnContext("ghost")).toBeNull();
	});

	it("dispatch without an open turn still creates a span (logged-but-not-fatal)", () => {
		const tracker = new HandleMessageTracker({ watchdogIntervalMs: 0 });
		tracker.openDispatch("thread-orphan", "call-1", "tool_a");
		expect(tracker.listOpenDispatches()).toEqual(["call-1"]);
		tracker.closeDispatch("call-1");
		const dispatch = findSpan("tool.dispatch");
		expect(dispatch).toBeDefined();
	});
});

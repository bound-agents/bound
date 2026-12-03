import { type Attributes, context, type Span, SpanStatusCode, trace } from "@opentelemetry/api";

/** How a traced wait settled. */
export type LoopWaitOutcome = "resolved" | "timeout" | "aborted";

/** Span attribute naming a wait's timeout budget in milliseconds. */
export const WAIT_TIMEOUT_ATTRIBUTE = "wait.timeout_ms";
/** Span attribute naming how a wait settled ({@link LoopWaitOutcome}). */
export const WAIT_OUTCOME_ATTRIBUTE = "wait.outcome";

function tracer() {
	return trace.getTracer("bound.loop");
}

/**
 * Run one loop phase inside a child span of the active span (normally
 * `loop.turn`). The span is active while `fn` runs, so nested work parents
 * under the phase. A throw records the exception and rethrows.
 */
export async function traceLoopPhase<T>(
	name: string,
	fn: (span: Span) => Promise<T> | T,
	attributes?: Attributes,
): Promise<T> {
	const span = tracer().startSpan(name, attributes ? { attributes } : undefined, context.active());
	try {
		const value = await context.with(trace.setSpan(context.active(), span), () => fn(span));
		span.setStatus({ code: SpanStatusCode.OK });
		return value;
	} catch (error) {
		const err = error instanceof Error ? error : new Error(String(error));
		span.recordException(err);
		span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
		throw error;
	} finally {
		span.end();
	}
}

/**
 * Trace a bounded wait. The span records its budget up front and, when the
 * wait ends, how it settled. A wait that throws is recorded as `aborted` when
 * `isAborted()` reports so, and `resolved` (with an error status) otherwise.
 */
export async function traceLoopWait<T>(
	name: string,
	timeoutMs: number,
	fn: () => Promise<T>,
	classify: (value: T) => LoopWaitOutcome,
	options: { attributes?: Attributes; isAborted?: () => boolean } = {},
): Promise<T> {
	return traceLoopPhase(
		name,
		async (span) => {
			try {
				const value = await fn();
				span.setAttribute(WAIT_OUTCOME_ATTRIBUTE, classify(value));
				return value;
			} catch (error) {
				span.setAttribute(WAIT_OUTCOME_ATTRIBUTE, options.isAborted?.() ? "aborted" : "resolved");
				throw error;
			}
		},
		{ ...options.attributes, [WAIT_TIMEOUT_ATTRIBUTE]: timeoutMs },
	);
}

/**
 * Start a wait span that ends later, for waits that are not one awaited call
 * (a consumed stream). `settle` records the outcome and ends the span; only
 * its first call counts.
 */
export function startLoopWait(
	name: string,
	timeoutMs: number,
	attributes?: Attributes,
): { span: Span; settle: (outcome: LoopWaitOutcome, error?: unknown) => void } {
	const span = tracer().startSpan(
		name,
		{ attributes: { ...attributes, [WAIT_TIMEOUT_ATTRIBUTE]: timeoutMs } },
		context.active(),
	);
	let settled = false;
	return {
		span,
		settle(outcome, error) {
			if (settled) return;
			settled = true;
			span.setAttribute(WAIT_OUTCOME_ATTRIBUTE, outcome);
			if (error !== undefined) {
				const err = error instanceof Error ? error : new Error(String(error));
				span.recordException(err);
				span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
			} else {
				span.setStatus({ code: SpanStatusCode.OK });
			}
			span.end();
		},
	};
}

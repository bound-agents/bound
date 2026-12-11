import {
	type Attributes,
	type Context,
	context,
	createContextKey,
	type Span,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";

/** How a traced wait settled. */
export type LoopWaitOutcome = "resolved" | "timeout" | "aborted";

/** Span attribute naming a wait's timeout budget in milliseconds. */
export const WAIT_TIMEOUT_ATTRIBUTE = "wait.timeout_ms";
/** Span attribute naming how a wait settled ({@link LoopWaitOutcome}). */
export const WAIT_OUTCOME_ATTRIBUTE = "wait.outcome";
/** Phase-span attribute: total ms spent in waits detached from the phase. */
export const PHASE_DETACHED_WAIT_ATTRIBUTE = "loop.detached_wait_ms";
/** Phase-span attribute: phase wall time minus detached waits, in ms. */
export const PHASE_SELF_TIME_ATTRIBUTE = "loop.self_ms";

interface ActivePhase {
	span: Span;
	parent: Context;
	detachedWaitMs: number;
}

const ACTIVE_PHASE = createContextKey("bound.loop.active-phase");

function tracer() {
	return trace.getTracer("bound.loop");
}

/** A loop phase span opened now and ended later by its owner. */
export interface OpenLoopPhase {
	span: Span;
	/** Run `fn` with the phase span (and phase accounting) active. */
	run<T>(fn: (span: Span) => Promise<T> | T): Promise<T>;
	/** Record the outcome and end the span; only the first call counts. */
	end(error?: unknown): void;
}

/**
 * Open one loop phase as a child span of the active span (normally
 * `loop.turn`) without binding its lifetime to a single call. Work run through
 * `run()` parents under the phase. Used when a phase starts before the step
 * that finishes it, e.g. tool execution precommitted while the model streams.
 */
export function openLoopPhase(name: string, attributes?: Attributes): OpenLoopPhase {
	const parent = context.active();
	const span = tracer().startSpan(name, attributes ? { attributes } : undefined, parent);
	const phase: ActivePhase = { span, parent, detachedWaitMs: 0 };
	const phaseContext = trace.setSpan(parent, span).setValue(ACTIVE_PHASE, phase);
	const startedAt = performance.now();
	let ended = false;
	return {
		span,
		async run<T>(fn: (span: Span) => Promise<T> | T): Promise<T> {
			return context.with(phaseContext, () => fn(span));
		},
		end(error?: unknown) {
			if (ended) return;
			ended = true;
			if (error !== undefined) {
				const err = error instanceof Error ? error : new Error(String(error));
				span.recordException(err);
				span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
			} else {
				span.setStatus({ code: SpanStatusCode.OK });
			}
			if (phase.detachedWaitMs > 0) {
				span.setAttribute(PHASE_DETACHED_WAIT_ATTRIBUTE, phase.detachedWaitMs);
				span.setAttribute(
					PHASE_SELF_TIME_ATTRIBUTE,
					Math.max(0, performance.now() - startedAt - phase.detachedWaitMs),
				);
			}
			span.end();
		},
	};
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
	const phase = openLoopPhase(name, attributes);
	try {
		const value = await phase.run(fn);
		phase.end();
		return value;
	} catch (error) {
		phase.end(error);
		throw error;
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
	options: {
		attributes?: Attributes;
		isAborted?: () => boolean;
		/**
		 * Record the wait as a sibling of the enclosing loop phase (parented to
		 * the phase's parent, linked back to the phase) and subtract its time
		 * from the phase's self-time accounting. Work started inside the wait
		 * still parents under the wait span. No-op outside a traced phase.
		 */
		detachFromPhase?: boolean;
	} = {},
): Promise<T> {
	const attributes = { ...options.attributes, [WAIT_TIMEOUT_ATTRIBUTE]: timeoutMs };
	const phase = options.detachFromPhase
		? (context.active().getValue(ACTIVE_PHASE) as ActivePhase | undefined)
		: undefined;
	const run = async (span: Span): Promise<T> => {
		try {
			const value = await fn();
			span.setAttribute(WAIT_OUTCOME_ATTRIBUTE, classify(value));
			return value;
		} catch (error) {
			span.setAttribute(WAIT_OUTCOME_ATTRIBUTE, options.isAborted?.() ? "aborted" : "resolved");
			throw error;
		}
	};
	if (!phase) return traceLoopPhase(name, run, attributes);

	const span = tracer().startSpan(
		name,
		{
			attributes: { ...attributes, "loop.detached_from": phaseName(phase.span) },
			links: [
				{ context: phase.span.spanContext(), attributes: { "link.kind": "enclosing_phase" } },
			],
		},
		phase.parent,
	);
	const startedAt = performance.now();
	try {
		const value = await context.with(trace.setSpan(context.active(), span), () => run(span));
		span.setStatus({ code: SpanStatusCode.OK });
		return value;
	} catch (error) {
		const err = error instanceof Error ? error : new Error(String(error));
		span.recordException(err);
		span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
		throw error;
	} finally {
		phase.detachedWaitMs += Math.max(0, performance.now() - startedAt);
		span.end();
	}
}

function phaseName(span: Span): string {
	const named = span as Span & { name?: unknown };
	return typeof named.name === "string" ? named.name : "unknown";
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

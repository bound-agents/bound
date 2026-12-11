import { extractTraceContext } from "@bound/shared";
import {
	type Attributes,
	context,
	type Span,
	SpanKind,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import type { Context, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";

const TRACER_NAME = "bound.web";

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function recordSpanError(span: Span, error: unknown): void {
	const exception = toError(error);
	span.recordException(exception);
	span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
}

/**
 * The route template that produced the response, or null when no concrete
 * route handled the request (404 fallthrough, or a wildcard middleware that
 * answered on its own). Templates such as `/api/threads/:id` keep span names
 * low-cardinality; raw request paths never become span names.
 */
function resolveRouteTemplate(c: Context): string | null {
	const template = routePath(c);
	if (!template || template === "*" || template.endsWith("/*")) return null;
	return template;
}

/**
 * Hono middleware that wraps every request it sees in one `SERVER` span on the
 * `bound.web` tracer. The span starts as `<METHOD>` and is renamed to
 * `<METHOD> <route template>` once routing resolves the handler. 5xx responses
 * and exceptions Hono routed through `onError` set error status; a W3C
 * `traceparent` request header parents the span.
 */
export function apiTracingMiddleware(): MiddlewareHandler {
	return async (c, next) => {
		const method = c.req.method;
		const traceparent = c.req.header("traceparent");
		const parentContext = traceparent
			? extractTraceContext({
					traceparent,
					...(c.req.header("tracestate") ? { tracestate: c.req.header("tracestate") ?? "" } : {}),
				})
			: context.active();
		const tracer = trace.getTracer(TRACER_NAME);
		await tracer.startActiveSpan(
			method,
			{
				kind: SpanKind.SERVER,
				attributes: { "http.request.method": method, "url.path": c.req.path },
			},
			parentContext,
			async (span) => {
				try {
					await next();
				} catch (error) {
					span.setAttribute("http.response.status_code", 500);
					recordSpanError(span, error);
					span.end();
					throw error;
				}
				const route = resolveRouteTemplate(c);
				if (route) {
					span.setAttribute("http.route", route);
					span.updateName(`${method} ${route}`);
				}
				const status = c.res.status;
				span.setAttribute("http.response.status_code", status);
				if (c.error) {
					recordSpanError(span, c.error);
				} else if (status >= 500) {
					span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
				}
				span.end();
			},
		);
	};
}

/**
 * Run one step of an API handler inside a `web.api.*` child span so slow DB,
 * filesystem, or remote work is attributable under the request's `SERVER`
 * span. Works for synchronous and promise-returning steps; a thrown error or
 * rejected promise records an exception and error status before propagating.
 */
export function traceApiStep<T>(name: string, fn: () => T, attributes?: Attributes): T {
	return trace.getTracer(TRACER_NAME).startActiveSpan(name, { attributes }, (span) => {
		let result: T;
		try {
			result = fn();
		} catch (error) {
			recordSpanError(span, error);
			span.end();
			throw error;
		}
		if (result instanceof Promise) {
			return result.then(
				(value) => {
					span.end();
					return value;
				},
				(error: unknown) => {
					recordSpanError(span, error);
					span.end();
					throw error;
				},
			) as T;
		}
		span.end();
		return result;
	});
}

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { initTelemetry, shutdownTelemetry, TypedEventEmitter } from "@bound/shared";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { Hono } from "hono";
import { createWebApp } from "../index";
import { apiTracingMiddleware, traceApiStep, trackApiRouteHandlers } from "../lib/api-tracing";

let exporter: InMemorySpanExporter;

beforeAll(async () => {
	await shutdownTelemetry();
	trace.disable();
	exporter = new InMemorySpanExporter();
	initTelemetry("web-api-tracing-test", { enabled: true, traceExporter: exporter });
});

afterAll(async () => {
	await shutdownTelemetry();
	trace.disable();
});

beforeEach(() => {
	exporter.reset();
});

function finished(): ReadableSpan[] {
	return exporter.getFinishedSpans();
}

function serverSpans(): ReadableSpan[] {
	return finished().filter((span) => span.kind === SpanKind.SERVER);
}

function tracedApp(): Hono {
	const sub = new Hono()
		.get("/:id", (c) => c.json({ id: c.req.param("id") }))
		.get("/:id/steps", async (c) => {
			const first = traceApiStep("web.api.test.sync", () => 1, { "test.kind": "sync" });
			const second = await traceApiStep("web.api.test.async", async () => 2);
			return c.json({ total: first + second });
		})
		.get("/:id/boom", () => {
			throw new Error("handler exploded");
		})
		.get("/:id/unavailable", (c) => c.json({ error: "down" }, 503));
	const app = new Hono();
	trackApiRouteHandlers(app);
	app.use("/api/*", apiTracingMiddleware());
	app.route("/api/widgets", sub);
	return app;
}

describe("apiTracingMiddleware", () => {
	it("names the SERVER span by method and route template, never the raw ID", async () => {
		const res = await tracedApp().fetch(new Request("http://localhost/api/widgets/abc-123"));
		expect(res.status).toBe(200);

		const [span] = serverSpans();
		expect(span.name).toBe("GET /api/widgets/:id");
		expect(span.name).not.toContain("abc-123");
		expect(span.attributes["http.request.method"]).toBe("GET");
		expect(span.attributes["http.route"]).toBe("/api/widgets/:id");
		expect(span.attributes["http.response.status_code"]).toBe(200);
		expect(span.attributes["url.path"]).toBe("/api/widgets/abc-123");
		expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
	});

	it("names a literal handler that answers before a matching parameter route", async () => {
		const skills = new Hono().get("/mcp", (c) => c.text("mcp")).get("/:id", (c) => c.text("id"));
		const app = new Hono();
		trackApiRouteHandlers(app);
		app.use("/api/*", apiTracingMiddleware());
		app.route("/api/skills", skills);
		app.get("*", (c) => c.text("fallback"));

		const res = await app.request("/api/skills/mcp");
		expect(await res.text()).toBe("mcp");
		const [span] = serverSpans();
		expect(span.name).toBe("GET /api/skills/mcp");
		expect(span.attributes["http.route"]).toBe("/api/skills/mcp");
	});

	it("attributes a route that answers after a concrete handler delegates with next()", async () => {
		const app = new Hono();
		trackApiRouteHandlers(app);
		app.use("/api/*", apiTracingMiddleware());
		app.get("/api/skills/mcp", async (_c, next) => {
			await next();
		});
		app.get("/api/skills/:id", (c) => c.text(c.req.param("id")));

		const res = await app.request("/api/skills/mcp");
		expect(await res.text()).toBe("mcp");
		const [span] = serverSpans();
		expect(span.name).toBe("GET /api/skills/:id");
		expect(span.attributes["http.route"]).toBe("/api/skills/:id");
	});

	it("parents traceApiStep child spans under the request span", async () => {
		const res = await tracedApp().fetch(new Request("http://localhost/api/widgets/w1/steps"));
		expect(await res.json()).toEqual({ total: 3 });

		const [server] = serverSpans();
		expect(server.name).toBe("GET /api/widgets/:id/steps");
		const children = finished().filter((span) => span.name.startsWith("web.api.test."));
		expect(children.map((span) => span.name).sort()).toEqual([
			"web.api.test.async",
			"web.api.test.sync",
		]);
		for (const child of children) {
			expect(child.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
			expect(child.spanContext().traceId).toBe(server.spanContext().traceId);
		}
		expect(children.find((s) => s.name === "web.api.test.sync")?.attributes["test.kind"]).toBe(
			"sync",
		);
	});

	it("records thrown handler errors as an exception with error status and 500", async () => {
		const res = await tracedApp().fetch(new Request("http://localhost/api/widgets/w1/boom"));
		expect(res.status).toBe(500);

		const [span] = serverSpans();
		expect(span.name).toBe("GET /api/widgets/:id/boom");
		expect(span.attributes["http.response.status_code"]).toBe(500);
		expect(span.status.code).toBe(SpanStatusCode.ERROR);
		expect(span.status.message).toBe("handler exploded");
		expect(span.events.filter((event) => event.name === "exception")).toHaveLength(1);
	});

	it("marks 5xx responses as errors without an exception event", async () => {
		const res = await tracedApp().fetch(new Request("http://localhost/api/widgets/w1/unavailable"));
		expect(res.status).toBe(503);

		const [span] = serverSpans();
		expect(span.attributes["http.response.status_code"]).toBe(503);
		expect(span.status.code).toBe(SpanStatusCode.ERROR);
		expect(span.events).toHaveLength(0);
	});

	it("leaves 4xx responses unset and omits http.route for unmatched paths", async () => {
		const res = await tracedApp().fetch(new Request("http://localhost/api/nothing/here"));
		expect(res.status).toBe(404);

		const [span] = serverSpans();
		expect(span.name).toBe("GET");
		expect(span.attributes["http.route"]).toBeUndefined();
		expect(span.attributes["http.response.status_code"]).toBe(404);
		expect(span.status.code).toBe(SpanStatusCode.UNSET);
	});

	it("continues a W3C traceparent from the request", async () => {
		const traceId = "0af7651916cd43dd8448eb211c80319c";
		const parentSpanId = "b7ad6b7169203331";
		await tracedApp().fetch(
			new Request("http://localhost/api/widgets/w1", {
				headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
			}),
		);

		const [span] = serverSpans();
		expect(span.spanContext().traceId).toBe(traceId);
		expect(span.parentSpanContext?.spanId).toBe(parentSpanId);
	});
});

describe("traceApiStep", () => {
	it("records sync throws and async rejections on the step span", async () => {
		expect(() =>
			traceApiStep("web.api.test.throw", () => {
				throw new Error("sync failure");
			}),
		).toThrow("sync failure");
		await expect(
			traceApiStep("web.api.test.reject", async () => {
				throw new Error("async failure");
			}),
		).rejects.toThrow("async failure");

		for (const name of ["web.api.test.throw", "web.api.test.reject"]) {
			const span = finished().find((s) => s.name === name);
			expect(span?.status.code).toBe(SpanStatusCode.ERROR);
			expect(span?.events.filter((event) => event.name === "exception")).toHaveLength(1);
		}
	});
});

describe("createWebApp API spans", () => {
	let db: Database;
	let app: Hono;

	beforeAll(async () => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		app = await createWebApp(db, new TypedEventEmitter(), { operatorUserId: "op" });
	});

	afterAll(() => {
		db.close();
	});

	it("emits route-template spans and handler step spans for page-navigation endpoints", async () => {
		const cases: Array<{ path: string; name: string; step: string; status: number }> = [
			{ path: "/api/threads", name: "GET /api/threads", step: "web.api.threads.list", status: 200 },
			{
				path: "/api/threads/missing-thread/messages",
				name: "GET /api/threads/:threadId/messages",
				step: "web.api.threads.lookup",
				status: 404,
			},
			{
				path: "/api/memory/graph",
				name: "GET /api/memory/graph",
				step: "web.api.memory.graph.overview",
				status: 200,
			},
			{ path: "/api/tasks", name: "GET /api/tasks", step: "web.api.tasks.list", status: 200 },
			{
				path: "/api/status/network",
				name: "GET /api/status/network",
				step: "web.api.status.network.hosts",
				status: 200,
			},
			{
				path: "/api/mcp/servers",
				name: "GET /api/mcp/servers",
				step: "web.api.mcp.servers.hosts",
				status: 200,
			},
		];
		for (const { path, name, step, status } of cases) {
			exporter.reset();
			const res = await app.fetch(
				new Request(`http://localhost:3001${path}`, { headers: { host: "localhost:3001" } }),
			);
			expect(res.status).toBe(status);
			const [server] = serverSpans();
			expect(server?.name).toBe(name);
			expect(server?.attributes["http.response.status_code"]).toBe(status);
			const child = finished().find((span) => span.name === step);
			expect(child?.parentSpanContext?.spanId).toBe(server?.spanContext().spanId);
		}
	});

	it.each(["/api/skills/mcp", "/api/webhooks/unauthenticated-switch"])(
		"attributes the mounted literal route %s rather than its parameter sibling",
		async (path) => {
			const res = await app.request(path, { headers: { host: "localhost" } });
			expect(res.status).toBe(200);
			const [span] = serverSpans();
			expect(span.name).toBe(`GET ${path}`);
			expect(span.attributes["http.route"]).toBe(path);
		},
	);

	it("traces requests the Host-header guard rejects", async () => {
		const res = await app.fetch(
			new Request("http://localhost:3001/api/status", { headers: { host: "evil.example.com" } }),
		);
		expect(res.status).toBe(400);
		const [server] = serverSpans();
		expect(server.attributes["http.response.status_code"]).toBe(400);
		expect(server.attributes["http.request.method"]).toBe("GET");
		expect(server.name).toBe("GET");
		expect(server.attributes["http.route"]).toBeUndefined();
	});
});

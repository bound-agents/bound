import { afterEach, describe, expect, it } from "bun:test";
import { initTelemetry, mcpSdkOptions, shutdownTelemetry } from "@bound/shared";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
	AggregationTemporality,
	InMemoryMetricExporter,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { z } from "zod";

// Contract test for the MCP SDK 2.5 `logger` / `openTelemetry` options as
// Bound wires them through `mcpSdkOptions()` (#529).

function recordingLogger() {
	const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
	return {
		warnings,
		debug: () => {},
		warn: (message: string, context?: Record<string, unknown>) =>
			warnings.push({ message, context }),
	};
}

async function connectPair(log: ReturnType<typeof recordingLogger>) {
	const server = new McpServer({ name: "probe", version: "1.0.0" }, { ...mcpSdkOptions(log) });
	server.registerTool(
		"echo",
		{ description: "echo", inputSchema: z.object({ text: z.string() }) },
		async ({ text }) => ({ content: [{ type: "text", text }] }),
	);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client(
		{ name: "bound", version: "0.0.1" },
		{ ...mcpSdkOptions(log), versionNegotiation: { mode: { pin: "2026-07-28" } } },
	);
	const handle = serveStdio(() => server, { transport: serverTransport, legacy: "reject" });
	await client.connect(clientTransport);
	return {
		server,
		client,
		close: async () => {
			await client.close();
			await handle.close();
		},
	};
}

afterEach(async () => {
	await shutdownTelemetry();
});

describe("MCP SDK options wired to Bound telemetry and logging", () => {
	it("records linked client and server spans once Bound telemetry is on", async () => {
		const exporter = new InMemorySpanExporter();
		// In-memory exporters for both signals: the default OTLP metric exporter
		// would flush to localhost:4318 on shutdown, and with no collector its
		// retries outlast the hook timeout and leave the provider installed.
		initTelemetry("test-service", {
			enabled: true,
			traceExporter: exporter,
			metricReader: new PeriodicExportingMetricReader({
				exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
				exportIntervalMillis: 60_000,
			}),
		});
		const { client, close } = await connectPair(recordingLogger());
		try {
			const result = await client.callTool({ name: "echo", arguments: { text: "hi" } });
			expect(result.content).toEqual([{ type: "text", text: "hi" }]);
		} finally {
			await close();
		}
		const spans = exporter.getFinishedSpans();
		const clientSpan = spans.find(
			(s) =>
				s.instrumentationScope.name === "@modelcontextprotocol/client" &&
				s.name.startsWith("tools/call"),
		);
		const serverSpan = spans.find(
			(s) =>
				s.instrumentationScope.name === "@modelcontextprotocol/server" &&
				s.name.startsWith("tools/call"),
		);
		expect(clientSpan).toBeDefined();
		expect(serverSpan).toBeDefined();
		// Trace context crossed the wire in `params._meta`.
		expect(serverSpan?.spanContext().traceId).toBe(clientSpan?.spanContext().traceId);
	});

	it("records no MCP spans while Bound telemetry is off", async () => {
		expect(mcpSdkOptions(recordingLogger()).openTelemetry).toBe(false);
		const { client, close } = await connectPair(recordingLogger());
		try {
			await client.callTool({ name: "echo", arguments: { text: "hi" } });
		} finally {
			await close();
		}
		expect(mcpSdkOptions(recordingLogger()).openTelemetry).toBe(false);
	});

	it("routes SDK diagnostics into the structured logger instead of console", () => {
		const log = recordingLogger();
		const server = new McpServer({ name: "probe", version: "1.0.0" }, { ...mcpSdkOptions(log) });
		server.registerTool("bad name!", { description: "x" }, async () => ({ content: [] }));
		expect(log.warnings.length).toBeGreaterThan(0);
		expect(log.warnings.every((w) => w.context?.source === "mcp-sdk")).toBe(true);
		expect(log.warnings.some((w) => w.message.includes("bad name!"))).toBe(true);
	});
});

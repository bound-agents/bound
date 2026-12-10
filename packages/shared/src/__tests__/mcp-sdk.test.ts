import { afterEach, describe, expect, it } from "bun:test";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { mcpSdkOptions, toMcpSdkLogger } from "../mcp-sdk.js";
import { initTelemetry, isTelemetryEnabled, shutdownTelemetry } from "../telemetry.js";

type Call = { level: "debug" | "warn"; message: string; context?: Record<string, unknown> };

function recordingLogger() {
	const calls: Call[] = [];
	return {
		calls,
		debug: (message: string, context?: Record<string, unknown>) =>
			calls.push({ level: "debug", message, context }),
		warn: (message: string, context?: Record<string, unknown>) =>
			calls.push({ level: "warn", message, context }),
	};
}

afterEach(async () => {
	await shutdownTelemetry();
});

describe("toMcpSdkLogger", () => {
	it("routes console-style SDK diagnostics into the structured logger", () => {
		const log = recordingLogger();
		const sdk = toMcpSdkLogger(log);
		sdk.warn('[mcp-sdk] Tool name validation warning for "x y":');
		sdk.debug("trace", "detail");
		expect(log.calls).toEqual([
			{
				level: "warn",
				message: 'mcp_sdk: [mcp-sdk] Tool name validation warning for "x y":',
				context: { source: "mcp-sdk" },
			},
			{ level: "debug", message: "mcp_sdk: trace detail", context: { source: "mcp-sdk" } },
		]);
	});

	it("moves non-string arguments into structured context and serializes errors", () => {
		const log = recordingLogger();
		const sdk = toMcpSdkLogger(log);
		const error = new Error("boom");
		sdk.warn("refresh failed", error, { status: 401 });
		const call = log.calls[0];
		expect(call?.message).toBe("mcp_sdk: refresh failed");
		expect(call?.context?.source).toBe("mcp-sdk");
		const details = call?.context?.details as unknown[];
		expect(details).toHaveLength(2);
		expect(details[0]).toMatchObject({ name: "Error", message: "boom" });
		expect(details[1]).toEqual({ status: 401 });
	});

	it("uses a fixed message when the SDK passes no string", () => {
		const log = recordingLogger();
		toMcpSdkLogger(log).warn({ code: 1 });
		expect(log.calls[0]).toEqual({
			level: "warn",
			message: "mcp_sdk: diagnostic",
			context: { source: "mcp-sdk", details: [{ code: 1 }] },
		});
	});

	it("tags the server name when given one", () => {
		const log = recordingLogger();
		toMcpSdkLogger(log, { server: "github" }).warn("x");
		expect(log.calls[0]?.context).toEqual({ source: "mcp-sdk", server: "github" });
	});
});

describe("mcpSdkOptions", () => {
	it("leaves SDK OpenTelemetry off while the bootstrap has not installed a provider", () => {
		expect(isTelemetryEnabled()).toBe(false);
		const opts = mcpSdkOptions(recordingLogger());
		expect(opts.openTelemetry).toBe(false);
		expect(typeof opts.logger.warn).toBe("function");
		expect(typeof opts.logger.debug).toBe("function");
	});

	it("turns SDK OpenTelemetry on once initTelemetry has installed a provider", () => {
		initTelemetry("test-service", { enabled: true, traceExporter: new InMemorySpanExporter() });
		expect(isTelemetryEnabled()).toBe(true);
		expect(mcpSdkOptions(recordingLogger()).openTelemetry).toBe(true);
	});

	it("reports telemetry off again after shutdown", async () => {
		initTelemetry("test-service", { enabled: true, traceExporter: new InMemorySpanExporter() });
		await shutdownTelemetry();
		expect(isTelemetryEnabled()).toBe(false);
		expect(mcpSdkOptions(recordingLogger()).openTelemetry).toBe(false);
	});
});

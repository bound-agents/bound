import type { Logger } from "./logger.js";
import { isTelemetryEnabled } from "./telemetry.js";

/**
 * Structural match for the MCP SDK's `SdkLogger` (`@modelcontextprotocol/client`
 * and `/server` 2.5+): a console-compatible sink for local SDK diagnostics
 * (tool-name validation, OAuth refresh failures, schema fallbacks). Distinct
 * from MCP protocol logging (`notifications/message`).
 */
export interface McpSdkLogger {
	debug(...args: unknown[]): void;
	warn(...args: unknown[]): void;
}

/** Options every Bound-constructed MCP `Client` / `McpServer` passes to the SDK. */
export interface McpSdkOptions {
	logger: McpSdkLogger;
	/**
	 * SDK OpenTelemetry spans, duration histograms, and W3C trace-context
	 * propagation through `params._meta`. True only when Bound's own
	 * `initTelemetry()` installed a provider, so a host with telemetry off
	 * sends byte-identical MCP messages.
	 */
	openTelemetry: boolean;
}

function serializeDetail(value: unknown): unknown {
	if (value instanceof Error) {
		return { name: value.name, message: value.message, stack: value.stack };
	}
	return value;
}

/**
 * Adapt a structured {@link Logger} to the SDK's console-style sink: string
 * arguments form the message, everything else lands in `context.details`.
 */
export function toMcpSdkLogger(
	logger: Pick<Logger, "debug" | "warn">,
	tags: Record<string, unknown> = {},
): McpSdkLogger {
	const emit = (level: "debug" | "warn", args: unknown[]): void => {
		const strings = args.filter((a): a is string => typeof a === "string");
		const details = args.filter((a) => typeof a !== "string").map(serializeDetail);
		const message = `mcp_sdk: ${strings.length > 0 ? strings.join(" ") : "diagnostic"}`;
		logger[level](message, {
			source: "mcp-sdk",
			...tags,
			...(details.length > 0 && { details }),
		});
	};
	return {
		debug: (...args) => emit("debug", args),
		warn: (...args) => emit("warn", args),
	};
}

/** SDK constructor options wiring MCP diagnostics and telemetry into Bound's own. */
export function mcpSdkOptions(
	logger: Pick<Logger, "debug" | "warn">,
	tags?: Record<string, unknown>,
): McpSdkOptions {
	return { logger: toMcpSdkLogger(logger, tags), openTelemetry: isTelemetryEnabled() };
}

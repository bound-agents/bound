import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { trace } from "@opentelemetry/api";
import pino from "pino";
import pinoPretty from "pino-pretty";
import { RotatingFileStream, resolveLogRotationPolicy } from "./rotating-file-stream.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
	debug(message: string, context?: Record<string, unknown>): void;
	info(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
	error(message: string, context?: Record<string, unknown>): void;
	/**
	 * True when the underlying logger would emit at `level` given the current
	 * LOG_LEVEL. Useful to short-circuit expensive context-building (e.g.,
	 * stringifying a large request body for debug-level logging).
	 */
	isLevelEnabled(level: LogLevel): boolean;
}

let rootLogger: pino.Logger | undefined;

function traceMixin(): Record<string, unknown> {
	const span = trace.getActiveSpan();
	if (!span) return {};
	const ctx = span.spanContext();
	return { trace_id: ctx.traceId, span_id: ctx.spanId, trace_flags: ctx.traceFlags };
}

/**
 * Directory the daemon's structured log rotates in: `<cwd>/logs`, holding
 * `bound.log` and its rotated generations `bound.log.1` … `bound.log.N`. The
 * `log_search` relay kind and the `logs` tool read this directory on the host
 * that owns it, so a service host's private data dir stays private.
 */
export function resolveLogDir(): string {
	return join(process.cwd(), "logs");
}

function getRootLogger(): pino.Logger {
	if (rootLogger) return rootLogger;

	const level = (process.env.LOG_LEVEL || "info") as pino.LevelWithSilent;

	if (level === "silent") {
		rootLogger = pino({ level, mixin: traceMixin });
		return rootLogger;
	}

	const logDir = resolveLogDir();
	mkdirSync(logDir, { recursive: true });
	const logFile = join(logDir, "bound.log");

	// Synchronous, size-rotated sink (BOUND_LOG_MAX_SIZE / BOUND_LOG_MAX_FILES,
	// default 50 MiB x 5). Each record is one blocking write(2), so a crash or
	// process.exit() right after a log call cannot drop the line, and rotation
	// lands between whole records.
	const fileStream = new RotatingFileStream({ path: logFile, ...resolveLogRotationPolicy() });
	const streams: pino.StreamEntry[] = [{ stream: fileStream, level }];

	if (process.env.BOUND_LOG_STDERR !== "0") {
		streams.push({
			stream: pinoPretty({
				destination: 2,
				colorize: true,
				translateTime: "HH:MM:ss.l",
				ignore: "pid,hostname",
				messageFormat: "[{package}/{component}] {msg}",
			}),
			level,
		});
	}

	rootLogger = pino({ level, mixin: traceMixin }, pino.multistream(streams));

	return rootLogger;
}

export function createLogger(pkg: string, component: string): Logger {
	const child = getRootLogger().child({ package: pkg, component });

	return {
		debug: (message, context) => child.debug(context ?? {}, message),
		info: (message, context) => child.info(context ?? {}, message),
		warn: (message, context) => child.warn(context ?? {}, message),
		error: (message, context) => child.error(context ?? {}, message),
		isLevelEnabled: (level) => child.isLevelEnabled(level),
	};
}

/** Discard the cached root logger so the next createLogger re-reads LOG_LEVEL. */
export function resetLogger(): void {
	rootLogger = undefined;
}

/**
 * Startup phase timing (#440). Every startNode phase logs one line when it
 * begins and one when it ends, carrying `duration_ms`, so a slow boot names the
 * phase that is actually slow instead of whichever line was printed last.
 */
import type { Logger } from "@bound/shared";

type PhaseLogger = Pick<Logger, "info" | "warn">;

function elapsedMs(startedAt: number): number {
	return Math.round(performance.now() - startedAt);
}

/** Time an async (or sync) startup phase, logging start, completion, and failure. */
export async function timePhase<T>(
	logger: PhaseLogger,
	phase: string,
	fn: () => Promise<T> | T,
): Promise<T> {
	logger.info(`[startup] ${phase}: starting`, { phase });
	const startedAt = performance.now();
	try {
		const result = await fn();
		logger.info(`[startup] ${phase}: done`, { phase, duration_ms: elapsedMs(startedAt) });
		return result;
	} catch (error) {
		logger.warn(`[startup] ${phase}: failed`, { phase, duration_ms: elapsedMs(startedAt) });
		throw error;
	}
}

/**
 * Time a synchronous sub-step inside a phase (schema migration, recovery scan,
 * freelist drain). Logs a single completion line with `duration_ms`; the
 * enclosing phase already logged where it started.
 */
export function timeStep<T>(logger: PhaseLogger, step: string, fn: () => T): T {
	const startedAt = performance.now();
	try {
		const result = fn();
		logger.info(`[startup] ${step}`, { step, duration_ms: elapsedMs(startedAt) });
		return result;
	} catch (error) {
		logger.warn(`[startup] ${step}: failed`, { step, duration_ms: elapsedMs(startedAt) });
		throw error;
	}
}

/** Async counterpart of {@link timeStep} for awaited sub-steps such as VFS hydration. */
export async function timeStepAsync<T>(
	logger: PhaseLogger,
	step: string,
	fn: () => Promise<T>,
): Promise<T> {
	const startedAt = performance.now();
	try {
		const result = await fn();
		logger.info(`[startup] ${step}`, { step, duration_ms: elapsedMs(startedAt) });
		return result;
	} catch (error) {
		logger.warn(`[startup] ${step}: failed`, { step, duration_ms: elapsedMs(startedAt) });
		throw error;
	}
}

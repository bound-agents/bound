import type { Logger } from "@bound/shared";

const SLOW_STEP_MS = 100;

/** Log only slow steps; callers supply correlation IDs, never prompt or payload bytes. */
export function logSlowStep(
	logger: Logger | undefined,
	message: string,
	step: string,
	startedAt: number,
	fields?: Record<string, unknown>,
): void {
	const durationMs = performance.now() - startedAt;
	if (durationMs >= SLOW_STEP_MS) {
		logger?.warn(message, { ...fields, step, durationMs: Math.round(durationMs) });
	}
}

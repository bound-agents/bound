import { setImmediate } from "node:timers/promises";

/** DB work stays on the owner connection; each iterator step releases the event loop. */
export async function drainValidationInBatches<T>(steps: Generator<void, T>): Promise<T> {
	for (let step = steps.next(); ; step = steps.next()) {
		if (step.done) return step.value;
		await setImmediate();
	}
}

/** Synchronous entry point for isolated validators; heartbeat uses the yielding runner. */
export function drainValidation<T>(steps: Generator<void, T>): T {
	for (let step = steps.next(); ; step = steps.next()) {
		if (step.done) return step.value;
	}
}

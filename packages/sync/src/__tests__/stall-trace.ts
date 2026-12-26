/**
 * Names the phase that stalled when a file-backed recovery test runs long.
 *
 * Windows CI occasionally loses 3 to 11 s inside one of these tests (#902, #906),
 * and the test's total says nothing about where. "loop blocked" separates a
 * synchronous stall from a wait for an event. Low CPU during a blocked loop means
 * this process was waiting on the OS (disk, process creation) or was not scheduled.
 */

/** A policy choice for reporting only: nothing fails or stops at this threshold. */
export const SLOW_PHASE_MS = 3_000;

const runtime = {
	now: () => performance.now(),
	cpuMs: () => {
		const { user, system } = process.cpuUsage();
		return (user + system) / 1000;
	},
	repeat: (tick: () => void): (() => unknown) => {
		const timer = setInterval(tick, 100);
		timer.unref();
		return () => clearInterval(timer);
	},
	log: (line: string): unknown => console.warn(line),
};

/** Runs one phase, sync or async, and prints a line only if it is slow. */
export function timed<T>(phase: string, run: () => T, host = runtime): T {
	const startedAt = host.now();
	const startedCpu = host.cpuMs();
	let lastTurn = startedAt;
	let blocked = 0;
	const turn = () => {
		const now = host.now();
		blocked = Math.max(blocked, now - lastTurn);
		lastTurn = now;
		return now - startedAt;
	};
	const report = (verb: string, elapsed: number) =>
		host.log(
			`[stall] ${phase} ${verb} ${Math.round(elapsed)} ms (loop blocked ${Math.round(blocked)} ms, cpu ${Math.round(host.cpuMs() - startedCpu)} ms)`,
		);
	const finish = () => {
		const elapsed = turn();
		if (elapsed >= SLOW_PHASE_MS) report("took", elapsed);
	};

	let result: T;
	try {
		result = run();
	} catch (error) {
		finish();
		throw error;
	}
	if (!(result instanceof Promise)) {
		finish();
		return result;
	}
	// A phase that never settles would otherwise leave no line at all.
	let announced = false;
	const stop = host.repeat(() => {
		const elapsed = turn();
		if (announced || elapsed < SLOW_PHASE_MS) return;
		announced = true;
		report("still running after", elapsed);
	});
	return result.finally(() => {
		stop();
		finish();
	}) as T;
}

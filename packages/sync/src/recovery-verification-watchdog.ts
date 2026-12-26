/** Shared deadline slots. DEADLINE is also the claim: 0 is unarmed or completed, -1 expired. */
export const DEADLINE = 0;
export const WALL_DEADLINE = 1;
export const LAST_TICK = 2;
export const SUSPENDED = 3;
export const DEADLINE_SLOTS = 4;
/**
 * A longer gap between 25 ms ticks means the process was not running. Some
 * platforms advance the monotonic clock during sleep, so time lost this way is
 * not evidence that the verifier was slow.
 */
export const MAX_TICK_GAP_MS = 1_000;

// A Blob module ships inside the compiled executable, as the daemon's event-loop
// watchdog does. This thread never touches SQLite. Its stdin read watches the
// OS pipe itself, not the SQLite thread's IPC disconnect callback or a PID.
const SOURCE = `
import { writeSync } from "node:fs";
self.onmessage = ({ data }) => {
	const deadline = new BigInt64Array(data);
	const killSelf = () => process.kill(process.pid, "SIGKILL");
	const input = Bun.stdin.stream().getReader();
	// There is no data protocol: EOF, unexpected input and read errors all mean
	// the verifier must stop. The only writer is held by the spawning process.
	void input.read().then(killSelf, killSelf);
	setInterval(() => {
		const until = Atomics.load(deadline, ${DEADLINE});
		if (until <= 0n) return;
		const wall = Date.now();
		const now = performance.timeOrigin + performance.now();
		if (now - Number(Atomics.load(deadline, ${LAST_TICK})) > ${MAX_TICK_GAP_MS})
			Atomics.store(deadline, ${SUSPENDED}, 1n);
		Atomics.store(deadline, ${LAST_TICK}, BigInt(Math.floor(now)));
		const overrun = now >= Number(until);
		if (!overrun && wall < Number(Atomics.load(deadline, ${WALL_DEADLINE}))) return;
		if (Atomics.compareExchange(deadline, ${DEADLINE}, until, -1n) !== until) return;
		writeSync(1, overrun && Atomics.load(deadline, ${SUSPENDED}) === 0n
			? '{"kind":"deadline-exceeded"}' : '{"kind":"clock-expired"}');
		killSelf();
	}, 25);
	self.postMessage("ready");
};
`;

export function startRecoveryWatchdog(deadline: BigInt64Array): Promise<void> {
	const url = URL.createObjectURL(new Blob([SOURCE], { type: "application/javascript" }));
	return new Promise((resolve, reject) => {
		try {
			const worker = new Worker(url, { smol: true });
			worker.onerror = () => {
				URL.revokeObjectURL(url);
				reject(new Error("Recovery watchdog failed"));
				process.kill(process.pid, "SIGKILL");
			};
			worker.onmessage = () => {
				URL.revokeObjectURL(url);
				resolve();
			};
			worker.postMessage(deadline.buffer);
		} catch (error) {
			URL.revokeObjectURL(url);
			reject(error);
		}
	});
}

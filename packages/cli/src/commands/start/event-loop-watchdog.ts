import { attachEventLoopLabel, eventLoopOperations, type Logger } from "@bound/shared";

const HEARTBEAT_MS = 1_000;
const STALE_MS = 5_000;
const REPEAT_MS = 5_000;

// A Blob module works in compiled binaries without a separate worker artifact.
// Write to stderr directly: parent-side logging cannot run during a stall, and
// independently rotating the parent's structured log would race its writer.
const SOURCE = `
import { writeSync } from "node:fs";
const names = ${JSON.stringify(Object.fromEntries(Object.entries(eventLoopOperations).map(([name, id]) => [id, name])))};
const now = () => Math.floor(performance.timeOrigin + performance.now());
function report(event, duration_ms, label) {
	const operation = names[Number(label >> 33n)] ?? "unlabeled work";
	const prefix = label & 0x1ffffffffn;
	const thread_id_prefix = prefix ? (prefix - 1n).toString(16).padStart(8, "0") : undefined;
	const location = operation + (thread_id_prefix ? " thread=" + thread_id_prefix : "");
	const duration = (duration_ms / 1000).toFixed(1) + "s";
	const msg = event === "event_loop_blocked"
		? "event loop blocked " + duration + " in " + location
		: "event loop recovered after " + duration + " in " + location;
	writeSync(2, JSON.stringify({ event, time: Date.now(), pid: process.pid, duration_ms, operation, thread_id_prefix, msg }) + "\\n");
}
self.onmessage = ({ data }) => {
	const heartbeat = new BigInt64Array(data, 0, 1);
	const label = new BigInt64Array(data, 8, 1);
	let lastBeat = 0;
	let lastReport = 0;
	let lastLabel = 0n;
	setInterval(() => {
		const beat = Number(Atomics.load(heartbeat, 0));
		const time = now();
		if (lastReport && beat !== lastBeat) {
			report("event_loop_recovered", beat - lastBeat, lastLabel);
			lastReport = 0;
		}
		lastBeat = beat;
		const age = time - beat;
		if (age < ${STALE_MS} || (lastReport && time - lastReport < ${REPEAT_MS})) return;
		const operation = Atomics.load(label, 0);
		if (Number(Atomics.load(heartbeat, 0)) !== beat) return;
		if (!lastReport) lastLabel = operation;
		lastReport = time;
		report("event_loop_blocked", age, operation);
	}, ${HEARTBEAT_MS});
};
`;

export function startEventLoopWatchdog(logger: Pick<Logger, "warn">): () => void {
	const buffer = new SharedArrayBuffer(16);
	const heartbeat = new BigInt64Array(buffer, 0, 1);
	const pulse = () => {
		// Unlike process.hrtime on Bun, the performance epoch agrees across isolates.
		Atomics.store(heartbeat, 0, BigInt(Math.floor(performance.timeOrigin + performance.now())));
	};
	const url = URL.createObjectURL(new Blob([SOURCE], { type: "application/javascript" }));
	let worker: Worker | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let detach: (() => void) | undefined;
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		detach?.();
		worker?.terminate();
		URL.revokeObjectURL(url);
	};
	try {
		pulse();
		worker = new Worker(url, { smol: true, ref: false });
		worker.onerror = (event) => {
			stop();
			logger.warn("Event loop watchdog stopped after a worker error", { error: event.message });
		};
		worker.postMessage(buffer);
		detach = attachEventLoopLabel(new BigInt64Array(buffer, 8, 1));
		timer = setInterval(pulse, HEARTBEAT_MS).unref();
	} catch (error) {
		stop();
		logger.warn("Could not start event loop watchdog", { error: String(error) });
	}
	return stop;
}

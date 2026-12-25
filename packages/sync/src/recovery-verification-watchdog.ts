// A Blob module ships inside the compiled executable, as the daemon's event-loop
// watchdog does. This thread never touches SQLite. Its stdin read watches the
// OS pipe itself, not the SQLite thread's IPC disconnect callback or a PID.
const SOURCE = `
self.onmessage = ({ data }) => {
	const deadline = new BigInt64Array(data);
	const killSelf = () => process.kill(process.pid, "SIGKILL");
	const input = Bun.stdin.stream().getReader();
	// There is no data protocol: EOF, unexpected input and read errors all mean
	// the verifier must stop. The only writer is held by the spawning process.
	void input.read().then(killSelf, killSelf);
	setInterval(() => {
		const until = Atomics.load(deadline, 0);
		if (until && performance.timeOrigin + performance.now() >= Number(until)) killSelf();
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

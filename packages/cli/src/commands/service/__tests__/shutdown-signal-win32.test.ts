import { describe, expect, it } from "bun:test";
import { RESTART_EXIT_CODE } from "../exit-codes";
import { daemonRestartFile, daemonStopFile } from "../paths";
import { DATA_DIR_ENV, installShutdownSignals } from "../shutdown-signal";

function harness() {
	const files = new Set<string>();
	let tick: () => void = () => {};
	let cancelled = false;
	const signals = installShutdownSignals({
		env: { BOUND_SUPERVISED: "1", [DATA_DIR_ENV]: "C:\\b\\data" },
		platform: "win32",
		on: () => {},
		off: () => {},
		exit: () => {},
		poll: (fn) => {
			tick = fn;
			return () => {
				cancelled = true;
			};
		},
		exists: (p) => files.has(p),
		unlink: (p) => files.delete(p),
	});
	return { files, signals, tick: () => tick(), cancelled: () => cancelled };
}

describe("installShutdownSignals on win32 (control files)", () => {
	it("clears stale files and maps daemon.restart to RESTART_EXIT_CODE", async () => {
		const h = harness();
		const done = h.signals.attach(
			async () => {},
			() => {},
		);
		h.files.add(daemonRestartFile("C:\\b\\data"));
		h.tick();
		expect(await done).toBe(RESTART_EXIT_CODE);
		expect(h.files.size).toBe(0);
		h.signals.dispose();
		expect(h.cancelled()).toBe(true);
	});

	it("maps daemon.stop to exit 0", async () => {
		const h = harness();
		const done = h.signals.attach(
			async () => {},
			() => {},
		);
		h.files.add(daemonStopFile("C:\\b\\data"));
		h.tick();
		expect(await done).toBe(0);
	});
});

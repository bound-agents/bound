import { describe, expect, it } from "bun:test";
import { RESTART_EXIT_CODE } from "../exit-codes";
import { installShutdownSignals, type ShutdownSignalDeps } from "../shutdown-signal";

function fakeDeps(overrides: Partial<ShutdownSignalDeps> = {}) {
	const listeners = new Map<string, Set<() => void>>();
	const exits: number[] = [];
	const deps: ShutdownSignalDeps = {
		env: {},
		platform: "darwin",
		on: (sig, fn) => {
			const set = listeners.get(sig) ?? new Set();
			set.add(fn);
			listeners.set(sig, set);
		},
		off: (sig, fn) => listeners.get(sig)?.delete(fn),
		exit: (code) => exits.push(code),
		...overrides,
	};
	const fire = (sig: string) => {
		for (const fn of listeners.get(sig) ?? []) fn();
	};
	const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
	return { deps, fire, exits, count };
}

describe("installShutdownSignals", () => {
	it("listens for SIGINT/SIGTERM only when not supervised", () => {
		const { deps } = fakeDeps();
		expect(installShutdownSignals(deps).signals).toEqual(["SIGINT", "SIGTERM"]);
	});

	it("adds SIGUSR2 under the supervisor on POSIX, never on win32", () => {
		const env = { BOUND_SUPERVISED: "1" };
		expect(installShutdownSignals(fakeDeps({ env }).deps).signals).toEqual([
			"SIGINT",
			"SIGTERM",
			"SIGUSR2",
		]);
		expect(installShutdownSignals(fakeDeps({ env, platform: "win32" }).deps).signals).toEqual([
			"SIGINT",
			"SIGTERM",
		]);
		expect(
			installShutdownSignals(fakeDeps({ env: { BOUND_SUPERVISED: "0" } }).deps).signals,
		).not.toContain("SIGUSR2");
	});

	it("exits directly for a signal that lands before the node is attached", () => {
		const { deps, fire, exits } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
		installShutdownSignals(deps);
		fire("SIGTERM");
		fire("SIGUSR2");
		expect(exits).toEqual([0, RESTART_EXIT_CODE]);
	});

	it("runs stop once on SIGTERM and resolves 0", async () => {
		const { deps, fire, exits } = fakeDeps();
		const signals = installShutdownSignals(deps);
		let stops = 0;
		const logs: string[] = [];
		const done = signals.attach(
			async () => {
				stops += 1;
			},
			(m) => logs.push(m),
		);
		fire("SIGTERM");
		fire("SIGINT");
		expect(await done).toBe(0);
		expect(stops).toBe(1);
		expect(exits).toEqual([]);
		expect(logs.join("\n")).toContain("Terminating");
	});

	it("resolves RESTART_EXIT_CODE on SIGUSR2 when supervised", async () => {
		const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
		const signals = installShutdownSignals(deps);
		const logs: string[] = [];
		const done = signals.attach(
			async () => {},
			(m) => logs.push(m),
		);
		fire("SIGUSR2");
		expect(await done).toBe(RESTART_EXIT_CODE);
		expect(logs.join("\n")).toContain("Restart requested");
	});

	it("resolves 1 when stop throws", async () => {
		const { deps, fire } = fakeDeps();
		const signals = installShutdownSignals(deps);
		const logs: string[] = [];
		const done = signals.attach(
			async () => {
				throw new Error("teardown broke");
			},
			(m) => logs.push(m),
		);
		fire("SIGINT");
		expect(await done).toBe(1);
		expect(logs.join("\n")).toContain("Shutdown failed: teardown broke");
	});

	it("dispose removes every listener", () => {
		const { deps, count } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
		const signals = installShutdownSignals(deps);
		expect(count()).toBe(3);
		signals.dispose();
		expect(count()).toBe(0);
	});

	it("registers on the real process by default and cleans up", () => {
		const before = ["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s));
		const signals = installShutdownSignals();
		expect(["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s))).toEqual(
			before.map((n) => n + 1),
		);
		signals.dispose();
		expect(["SIGINT", "SIGTERM"].map((s) => process.listenerCount(s))).toEqual(before);
	});

	describe("graceful-restart drain (#530)", () => {
		it("drains before stopping on SIGUSR2 and still resolves RESTART_EXIT_CODE", async () => {
			const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
			const signals = installShutdownSignals(deps);
			const order: string[] = [];
			let finishDrain: () => void = () => {};
			const done = signals.attach(
				async () => {
					order.push("stop");
				},
				() => {},
				() =>
					new Promise<void>((resolve) => {
						order.push("drain");
						finishDrain = () => {
							order.push("drained");
							resolve();
						};
					}),
			);
			fire("SIGUSR2");
			await Promise.resolve();
			expect(order).toEqual(["drain"]);
			finishDrain();
			expect(await done).toBe(RESTART_EXIT_CODE);
			expect(order).toEqual(["drain", "drained", "stop"]);
		});

		it("never drains on SIGTERM / SIGINT", async () => {
			const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
			const signals = installShutdownSignals(deps);
			let drains = 0;
			const done = signals.attach(
				async () => {},
				() => {},
				async () => {
					drains += 1;
				},
			);
			fire("SIGTERM");
			expect(await done).toBe(0);
			expect(drains).toBe(0);
		});

		it("a SIGTERM during the drain aborts the wait and exits 0", async () => {
			const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
			const signals = installShutdownSignals(deps);
			let stops = 0;
			let sawAbort = false;
			const done = signals.attach(
				async () => {
					stops += 1;
				},
				() => {},
				(signal) =>
					new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => {
							sawAbort = true;
							resolve();
						});
					}),
			);
			fire("SIGUSR2");
			fire("SIGTERM");
			expect(await done).toBe(0);
			expect(sawAbort).toBe(true);
			expect(stops).toBe(1);
		});

		it("a repeated SIGUSR2 during the drain cuts it short but keeps the restart code", async () => {
			const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
			const signals = installShutdownSignals(deps);
			const done = signals.attach(
				async () => {},
				() => {},
				(signal) =>
					new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
			);
			fire("SIGUSR2");
			fire("SIGUSR2");
			expect(await done).toBe(RESTART_EXIT_CODE);
		});

		it("stops anyway when the drain itself throws", async () => {
			const { deps, fire } = fakeDeps({ env: { BOUND_SUPERVISED: "1" } });
			const signals = installShutdownSignals(deps);
			let stops = 0;
			const logs: string[] = [];
			const done = signals.attach(
				async () => {
					stops += 1;
				},
				(m) => logs.push(m),
				async () => {
					throw new Error("drain broke");
				},
			);
			fire("SIGUSR2");
			expect(await done).toBe(RESTART_EXIT_CODE);
			expect(stops).toBe(1);
			expect(logs.join("\n")).toContain("Drain failed: drain broke");
		});
	});
});
